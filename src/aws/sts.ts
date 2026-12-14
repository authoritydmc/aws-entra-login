import { awsQueryRequest } from "../utils/aws.js";
import { parseXml, childText, findPath } from "../utils/xml.js";
import { AWSCredentials } from "../types.js";

export interface AssumeRoleOptions {
  samlAssertionBase64: string;
  roleArn: string;
  principalArn: string;
  durationSeconds?: number;
  region?: string;
}

function credentialsFromXml(doc: any, roleArn: string, fallbackDurationMs: number): AWSCredentials {
  const creds = findPath(doc, "AssumeRoleResponse", "AssumeRoleResult", "Credentials")
    || findPath(doc, "AssumeRoleWithSAMLResponse", "AssumeRoleWithSAMLResult", "Credentials");
  const accessKeyId = childText(creds, "AccessKeyId");
  const secretAccessKey = childText(creds, "SecretAccessKey");
  if (!accessKeyId || !secretAccessKey) {
    const errNode = findPath(doc, "ErrorResponse", "Error");
    const code = childText(errNode, "Code");
    const message = childText(errNode, "Message");
    const err: any = new Error(message || "STS returned empty credentials");
    err.name = code || "AwsError";
    throw err;
  }
  const accountIdMatch = roleArn.match(/arn:aws:iam::(\d+):role\//);
  const accountId = accountIdMatch ? accountIdMatch[1] : "unknown";
  const expiration = childText(creds, "Expiration");
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken: childText(creds, "SessionToken") || "",
    expiration: expiration ? new Date(expiration) : new Date(Date.now() + fallbackDurationMs),
    roleArn,
    accountId,
  };
}

/**
 * Exchange SAML 2.0 Assertion with AWS STS for temporary credentials.
 * (Unsigned request: the SAML assertion itself is the credential.)
 */
export async function assumeRoleWithSAML(options: AssumeRoleOptions): Promise<AWSCredentials> {
  const region = options.region || process.env.AWS_REGION || "us-east-1";
  const durationSeconds = options.durationSeconds || 3600;
  const body = new URLSearchParams({
    Action: "AssumeRoleWithSAML",
    Version: "2011-06-15",
    RoleArn: options.roleArn,
    PrincipalArn: options.principalArn,
    SAMLAssertion: options.samlAssertionBase64,
    DurationSeconds: String(durationSeconds),
  }).toString();

  const res = await fetch(`https://sts.${region}.amazonaws.com/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body,
  });
  const text = await res.text();
  const doc = parseXml(text);
  if (!res.ok) {
    const errNode = findPath(doc, "ErrorResponse", "Error");
    const code = childText(errNode, "Code");
    const message = childText(errNode, "Message");
    const err: any = new Error(message || text.slice(0, 300));
    err.name = code || "AwsError";
    throw err;
  }
  try {
    return credentialsFromXml(doc, options.roleArn, durationSeconds * 1000);
  } catch (err: any) {
    if (err.message && /STS returned empty credentials/.test(err.message)) {
      throw new Error("AWS STS AssumeRoleWithSAML returned empty credentials");
    }
    throw err;
  }
}

export interface AssumeChainedRoleOptions {
  baseCredentials: AWSCredentials;
  targetRoleArn: string;
  roleSessionName?: string;
  externalId?: string;
  durationSeconds?: number;
  region?: string;
}

/**
 * Assume a secondary destination IAM Role using base credentials (Role Chaining / Cross-Account Role Switch).
 */
export async function assumeChainedRole(options: AssumeChainedRoleOptions): Promise<AWSCredentials> {
  const region = options.region || process.env.AWS_REGION || "us-east-1";
  const durationSeconds = options.durationSeconds || 3600;
  const sessionName =
    options.roleSessionName ||
    `aws-entra-login-${Math.floor(Date.now() / 1000)}`;

  const doc = await awsQueryRequest({
    service: "sts",
    region,
    action: "AssumeRole",
    version: "2011-06-15",
    credentials: {
      accessKeyId: options.baseCredentials.accessKeyId,
      secretAccessKey: options.baseCredentials.secretAccessKey,
      sessionToken: options.baseCredentials.sessionToken || undefined,
    },
    queryParams: {
      RoleArn: options.targetRoleArn,
      RoleSessionName: sessionName,
      DurationSeconds: String(durationSeconds),
      ...(options.externalId ? { ExternalId: options.externalId } : {}),
    },
  });

  try {
    return credentialsFromXml(doc, options.targetRoleArn, durationSeconds * 1000);
  } catch (err: any) {
    if (err.message && /STS returned empty credentials/.test(err.message)) {
      throw new Error(`AWS STS AssumeRole for '${options.targetRoleArn}' returned empty credentials`);
    }
    throw err;
  }
}
