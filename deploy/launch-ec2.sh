#!/bin/bash
# Provision the Orbit gateway on EC2. Run in AWS CloudShell (us-east-1):
#   curl -fsSL https://raw.githubusercontent.com/yanzaaa/orbit-gateway/main/deploy/launch-ec2.sh | bash
# Safe to re-run: existing resources are reused. Creates an IAM instance role (Bedrock invoke + SSM),
# a security group (80/443 only), an Elastic IP, and a t4g.small Amazon Linux 2023 instance.
set -euo pipefail
export AWS_DEFAULT_REGION=${AWS_REGION:-us-east-1} AWS_PAGER=""
NAME=orbit-gateway ROLE=orbit-gateway-role TYPE=${ORBIT_INSTANCE_TYPE:-t4g.small}
RAW=https://raw.githubusercontent.com/yanzaaa/orbit-gateway/main/deploy

echo "== IAM role"
if ! aws iam get-role --role-name $ROLE >/dev/null 2>&1; then
  aws iam create-role --role-name $ROLE --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
fi
aws iam put-role-policy --role-name $ROLE --policy-name bedrock-invoke --policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["bedrock:InvokeModel","bedrock:InvokeModelWithResponseStream"],"Resource":"*"}]}'
aws iam attach-role-policy --role-name $ROLE --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
if ! aws iam get-instance-profile --instance-profile-name $ROLE >/dev/null 2>&1; then
  aws iam create-instance-profile --instance-profile-name $ROLE >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name $ROLE --role-name $ROLE
  sleep 15
fi

echo "== Security group"
VPC=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
[ "$VPC" != None ] || { echo "No default VPC in $AWS_DEFAULT_REGION."; exit 1; }
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=$NAME-sg Name=vpc-id,Values=$VPC \
  --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG" = None ]; then
  SG=$(aws ec2 create-security-group --group-name $NAME-sg --description "Orbit gateway HTTPS" --vpc-id $VPC \
    --query GroupId --output text)
  for port in 80 443; do
    aws ec2 authorize-security-group-ingress --group-id $SG --protocol tcp --port $port --cidr 0.0.0.0/0 >/dev/null
  done
fi

echo "== Elastic IP"
ALLOC=$(aws ec2 describe-addresses --filters Name=tag:Name,Values=$NAME --query 'Addresses[0].AllocationId' --output text)
if [ "$ALLOC" = None ]; then
  ALLOC=$(aws ec2 allocate-address --domain vpc \
    --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=$NAME}]" --query AllocationId --output text)
fi
IP=$(aws ec2 describe-addresses --allocation-ids $ALLOC --query 'Addresses[0].PublicIp' --output text)
DOMAIN="${IP//./-}.sslip.io"

echo "== Instance"
INSTANCE=$(aws ec2 describe-instances --filters Name=tag:Name,Values=$NAME \
  Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[0].Instances[0].InstanceId' --output text)
if [ "$INSTANCE" = None ]; then
  ARCH=arm64; [[ $TYPE == t4g.* || $TYPE == *g.* || $TYPE == *gd.* ]] || ARCH=x86_64
  AMI=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-$ARCH \
    --query Parameter.Value --output text)
  curl -fsSL $RAW/ec2-user-data.sh | sed "s/__ORBIT_DOMAIN__/$DOMAIN/" > /tmp/orbit-user-data.sh
  for _ in 1 2 3 4 5; do
    INSTANCE=$(aws ec2 run-instances --image-id $AMI --instance-type $TYPE --security-group-ids $SG \
      --iam-instance-profile Name=$ROLE --user-data file:///tmp/orbit-user-data.sh \
      --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2,HttpEndpoint=enabled \
      --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":8,"VolumeType":"gp3","Encrypted":true}}]' \
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME}]" \
      --query 'Instances[0].InstanceId' --output text) && break
    echo "Retrying launch (instance profile may still be propagating)..."; sleep 10
  done
  [ -n "$INSTANCE" ] && [ "$INSTANCE" != None ] || { echo "Launch failed."; exit 1; }
fi
aws ec2 wait instance-running --instance-ids $INSTANCE
aws ec2 associate-address --instance-id $INSTANCE --allocation-id $ALLOC >/dev/null

echo "== Waiting for https://$DOMAIN/healthz (first boot takes ~3-6 minutes)"
for _ in $(seq 1 60); do
  if curl -fsS --max-time 5 "https://$DOMAIN/healthz" >/dev/null 2>&1; then
    echo "ORBIT_GATEWAY_READY https://$DOMAIN/v1"; exit 0
  fi
  sleep 10
done
echo "ORBIT_GATEWAY_PENDING https://$DOMAIN/v1 (instance $INSTANCE still booting; re-run this script to check)"
