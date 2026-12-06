import test from 'node:test';
import assert from 'node:assert/strict';
import {awsCredentialsFromEnv, regionFromBedrockUrl, signRequest} from './sigv4.mjs';

const credentials = {accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'};

test('matches the AWS SigV4 get-vanilla test vector', () => {
  const headers = signRequest({method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1',
    service: 'service', credentials, date: new Date('2015-08-30T12:36:00Z')});
  assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
    'SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  assert.equal(headers['x-amz-date'], '20150830T123600Z');
});

test('reads AWS credentials and Bedrock regions safely', () => {
  assert.throws(() => awsCredentialsFromEnv({}), /AWS_ACCESS_KEY_ID/);
  assert.deepEqual(awsCredentialsFromEnv({AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE1234567', AWS_SECRET_ACCESS_KEY: 'secret',
    AWS_SESSION_TOKEN: ''}), {accessKeyId: 'AKIDEXAMPLE1234567', secretAccessKey: 'secret', sessionToken: undefined});
  assert.equal(regionFromBedrockUrl(new URL('https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1')), 'us-west-2');
  assert.equal(regionFromBedrockUrl(new URL('https://example.com/v1')), undefined);
  const signed = signRequest({method: 'POST', url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions',
    headers: {'content-type': 'application/json'}, body: '{}', region: 'us-east-1', service: 'bedrock',
    credentials: {...credentials, sessionToken: 'token'}});
  assert.match(signed.authorization, /SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,/);
  assert.equal(signed['x-amz-security-token'], 'token');
});
