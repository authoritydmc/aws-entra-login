import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseXml, childText, findPath } from "./xml.js";

/**
 * Zero-dependency AWS API transport: SigV4 signing + credential resolution
 * (env, shared credentials/config files incl. SSO cache and role chaining,
 * container credentials, EC2 IMDS) + JSON/Query protocol requests over
 * global fetch. Replaces the AWS SDK packages.
 */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

export interface AwsRequestOptions {
  profile?: string;
  region?: string;
  endpoint?: string;
  credentials?: AwsCredentials;
}

// ---------------------------------------------------------------------------
// SigV4 signing
// ---------------------------------------------------------------------------
function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}
function awsEscape(value: string): string {
  return encodeURIComponent(value).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface SignRequestParams {
  method: string;
  url: URL;
  region: string;
  service: string;
  credentials: AwsCredentials;
  headers?: Record<string, string>;
  body?: string;
  now?: Date;
  /** Set false only for reproducing the AWS docs example signature in tests. */
  includeContentSha256?: boolean;
}

export function signRequest(params: SignRequestParams): Record<string, string> {
  const { method, url, region, service, credentials } = params;
  const now = params.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const body = params.body || "";
  const payloadHash = sha256Hex(body);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers || {})) headers[k.toLowerCase()] = v;
  headers["host"] = url.host;
  headers["x-amz-date"] = amzDate;
  if (payloadHash) headers["x-amz-content-sha256"] = payloadHash;
  if (params.includeContentSha256 === false) delete headers["x-amz-content-sha256"];
  if (credentials.sessionToken) headers["x-amz-security-token"] = credentials.sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headers[k].trim().replace(/\s+/g, " ")}\n`).join("");
  const queryEntries = [...url.searchParams.entries()].sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const canonicalQuery = queryEntries.map(([k, v]) => `${awsEscape(k)}=${awsEscape(v)}`).join("&");
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames.join(";"),
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");

  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------------------
// INI files (shared credentials / config)
// ---------------------------------------------------------------------------
type IniSections = Map<string, Record<string, string>>;

function parseIni(content: string): IniSections {
  const sections: IniSections = new Map();
  let current: Record<string, string> | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const secMatch = line.match(/^\[(.+)\]$/);
    if (secMatch) {
      const name = secMatch[1].trim();
      current = sections.get(name) || {};
      sections.set(name, current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      const key = line.slice(0, eq).trim().toLowerCase();
      current[key] = line.slice(eq + 1).trim();
    }
  }
  return sections;
}

function readIni(file: string): IniSections {
  try {
    return parseIni(fs.readFileSync(file, "utf8"));
  } catch {
    return new Map();
  }
}

function credentialsFilePath(): string {
  return process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(os.homedir(), ".aws", "credentials");
}
function configFilePath(): string {
  return process.env.AWS_CONFIG_FILE || path.join(os.homedir(), ".aws", "config");
}

function mergedProfile(profile: string): Record<string, string> {
  const creds = readIni(credentialsFilePath());
  const config = readIni(configFilePath());
  const fromConfig = config.get(profile === "default" ? "default" : `profile ${profile}`) || {};
  const fromCreds = creds.get(profile) || {};
  return { ...fromConfig, ...fromCreds };
}

export function resolveRegion(provided?: string, profile?: string): string {
  if (provided) return provided;
  if (process.env.AWS_REGION) return process.env.AWS_REGION;
  if (process.env.AWS_DEFAULT_REGION) return process.env.AWS_DEFAULT_REGION;
  if (profile) {
    const region = mergedProfile(profile)["region"];
    if (region) return region;
  }
  return "us-east-1";
}

// ---------------------------------------------------------------------------
// Credential sources
// ---------------------------------------------------------------------------
function envCredentials(): AwsCredentials | null {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (accessKeyId && secretAccessKey) {
    return { accessKeyId, secretAccessKey, sessionToken: process.env.AWS_SESSION_TOKEN || undefined };
  }
  return null;
}

async function containerCredentials(): Promise<AwsCredentials | null> {
  const fullUri = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const relUri = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (!fullUri && !relUri) return null;
  const uri = fullUri || `http://169.254.170.2${relUri}`;
  try {
    const headers: Record<string, string> = {};
    if (process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN) headers["authorization"] = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const res = await fetch(uri, { headers, signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const j: any = await res.json();
    if (j.AccessKeyId && j.SecretAccessKey) {
      return { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, sessionToken: j.Token, expiration: j.Expiration ? new Date(j.Expiration) : undefined };
    }
  } catch {}
  return null;
}

async function imdsCredentials(): Promise<AwsCredentials | null> {
  const base = process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT || "http://169.254.169.254";
  try {
    const tokenRes = await fetch(`${base}/latest/api/token`, {
      method: "PUT",
      headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(1000),
    });
    if (!tokenRes.ok) return null;
    const token = await tokenRes.text();
    const headers = { "x-aws-ec2-metadata-token": token };
    const roleRes = await fetch(`${base}/latest/meta-data/iam/security-credentials/`, { headers, signal: AbortSignal.timeout(1000) });
    if (!roleRes.ok) return null;
    const role = (await roleRes.text()).trim();
    if (!role) return null;
    const credRes = await fetch(`${base}/latest/meta-data/iam/security-credentials/${role}`, { headers, signal: AbortSignal.timeout(1000) });
    if (!credRes.ok) return null;
    const j: any = await credRes.json();
    if (j.AccessKeyId && j.SecretAccessKey) {
      return { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, sessionToken: j.Token, expiration: j.Expiration ? new Date(j.Expiration) : undefined };
    }
  } catch {}
  return null;
}

interface SsoCacheEntry {
  accessToken?: string;
  expiresAt?: string;
  startUrl?: string;
}

function findSsoCachedToken(startUrl: string): string | null {
  const dir = path.join(os.homedir(), ".aws", "sso", "cache");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return null;
  }
  const entries: SsoCacheEntry[] = [];
  for (const f of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (parsed && typeof parsed.accessToken === "string" && parsed.expiresAt && new Date(parsed.expiresAt).getTime() > Date.now()) {
        entries.push(parsed);
      }
    } catch {}
  }
  const exact = entries.find((e) => e.startUrl === startUrl);
  if (exact?.accessToken) return exact.accessToken;
  const noStartUrl = entries.filter((e) => !e.startUrl);
  if (noStartUrl.length > 0) {
    noStartUrl.sort((a, b) => String(b.expiresAt).localeCompare(String(a.expiresAt)));
    return noStartUrl[0].accessToken || null;
  }
  return null;
}

async function ssoRoleCredentials(ssoRegion: string, accessToken: string, accountId: string, roleName: string): Promise<AwsCredentials> {
  const url = new URL(`https://portal.sso.${ssoRegion}.amazonaws.com/federation/credentials`);
  url.searchParams.set("access_token", accessToken);
  url.searchParams.set("account_id", accountId);
  url.searchParams.set("role_name", roleName);
  const res = await fetch(url.toString());
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok || !json?.roleCredentials?.accessKeyId) {
    throw new Error(`AWS SSO GetRoleCredentials failed (${res.status}): ${json?.error?.message || json?.message || text.slice(0, 200)}`);
  }
  const rc = json.roleCredentials;
  return {
    accessKeyId: rc.accessKeyId,
    secretAccessKey: rc.secretAccessKey,
    sessionToken: rc.sessionToken,
    expiration: rc.expiration ? new Date(rc.expiration) : undefined,
  };
}

// ---------------------------------------------------------------------------
// STS AssumeRole (signed Query API) — used for profile role chaining
// ---------------------------------------------------------------------------
async function stsAssumeRole(
  region: string,
  base: AwsCredentials,
  roleArn: string,
  sessionName: string,
  durationSeconds = 3600
): Promise<AwsCredentials> {
  const endpoint = process.env.AWS_ENDPOINT_URL_STS || `https://sts.${region}.amazonaws.com/`;
  const body = new URLSearchParams({
    Action: "AssumeRole",
    Version: "2011-06-15",
    RoleArn: roleArn,
    RoleSessionName: sessionName,
    DurationSeconds: String(durationSeconds),
  }).toString();
  const url = new URL(endpoint);
  const headers = signRequest({
    method: "POST",
    url,
    region,
    service: "sts",
    credentials: base,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body,
  });
  const res = await fetch(url.toString(), { method: "POST", headers, body });
  const text = await res.text();
  const doc = parseXml(text);
  const creds = findPath(doc, "AssumeRoleResponse", "AssumeRoleResult", "Credentials");
  const accessKeyId = childText(creds, "AccessKeyId");
  const secretAccessKey = childText(creds, "SecretAccessKey");
  if (!res.ok || !accessKeyId || !secretAccessKey) {
    const code = childText(findPath(doc, "ErrorResponse", "Error"), "Code");
    const message = childText(findPath(doc, "ErrorResponse", "Error"), "Message");
    throw new Error(`STS AssumeRole failed${code ? ` (${code})` : ""}: ${message || text.slice(0, 200)}`);
  }
  const expiration = childText(creds, "Expiration");
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken: childText(creds, "SessionToken"),
    expiration: expiration ? new Date(expiration) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Main resolver
// ---------------------------------------------------------------------------
async function resolveFromProfile(profile: string, regionHint: string, depth: number, allowEnv: boolean): Promise<AwsCredentials | null> {
  if (depth > 5) throw new Error(`AWS credential profile chain too deep at profile '${profile}'`);
  if (allowEnv) {
    const env = envCredentials();
    if (env) return env;
  }

  const merged = mergedProfile(profile);
  if (merged["aws_access_key_id"] && merged["aws_secret_access_key"]) {
    return {
      accessKeyId: merged["aws_access_key_id"],
      secretAccessKey: merged["aws_secret_access_key"],
      sessionToken: merged["aws_session_token"] || undefined,
    };
  }

  if (merged["role_arn"]) {
    let base: AwsCredentials | null = null;
    const region = merged["region"] || regionHint;
    if (merged["source_profile"]) {
      base = await resolveFromProfile(merged["source_profile"], region, depth + 1, false);
    } else if (merged["credential_source"] === "Environment") {
      base = envCredentials();
    } else if (merged["credential_source"] === "Ec2InstanceMetadata") {
      base = await imdsCredentials();
    }
    if (!base) {
      throw new Error(`AWS profile '${profile}' requires role assumption but no base credentials could be resolved (source_profile/credential_source unsupported or missing)`);
    }
    const sessionName = `aws-session-${Math.floor(Date.now() / 1000)}`;
    return stsAssumeRole(region, base, merged["role_arn"], sessionName);
  }

  // SSO (IAM Identity Center) profile
  let startUrl = merged["sso_start_url"];
  let ssoRegion = merged["sso_region"];
  if (!startUrl && merged["sso_session"]) {
    const config = readIni(configFilePath());
    const session = config.get(`sso-session ${merged["sso_session"]}`) || {};
    startUrl = session["sso_start_url"];
    ssoRegion = ssoRegion || session["sso_region"];
  }
  if (startUrl && merged["sso_account_id"] && merged["sso_role_name"]) {
    const token = findSsoCachedToken(startUrl);
    if (!token) {
      throw new Error(`No valid cached SSO token for ${startUrl}. Run 'aws sso login' (or aws-vault / aws-entra-login) first.`);
    }
    return ssoRoleCredentials(ssoRegion || regionHint, token, merged["sso_account_id"], merged["sso_role_name"]);
  }

  return null;
}

export async function resolveCredentials(options: AwsRequestOptions = {}): Promise<AwsCredentials> {
  const profile = options.profile || process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || "default";
  const regionHint = options.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";

  const fromProfile = await resolveFromProfile(profile, regionHint, 0, true);
  if (fromProfile) return fromProfile;

  const fromContainer = await containerCredentials();
  if (fromContainer) return fromContainer;

  const fromImds = await imdsCredentials();
  if (fromImds) return fromImds;

  throw new Error(
    `No AWS credentials found for profile '${profile}'. Set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, configure ~/.aws/credentials, run 'aws sso login', or provide container/instance metadata credentials.`
  );
}

async function resolveCredentialsOrDummyForCustomEndpoint(options: AwsRequestOptions): Promise<AwsCredentials> {
  if (options.credentials) return options.credentials;
  try {
    return await resolveCredentials(options);
  } catch (err) {
    if (options.endpoint || process.env.AWS_ENDPOINT_URL) {
      // LocalStack / local mocks accept any signed credentials.
      return { accessKeyId: "test", secretAccessKey: "test" };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Protocol requests
// ---------------------------------------------------------------------------
export async function awsJsonRequest(params: {
  service: string;
  region?: string;
  target: string;
  body: Record<string, unknown>;
  profile?: string;
  endpoint?: string;
  credentials?: AwsCredentials;
}): Promise<any> {
  const profile = params.profile || process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || "default";
  const region = resolveRegion(params.region, profile);
  const credentials = await resolveCredentialsOrDummyForCustomEndpoint({ ...params, region, profile });
  const endpointBase = params.endpoint || process.env.AWS_ENDPOINT_URL || `https://${params.service}.${region}.amazonaws.com`;
  const url = new URL(endpointBase);
  const body = JSON.stringify(params.body);
  const headers = signRequest({
    method: "POST",
    url,
    region,
    service: params.service,
    credentials,
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": params.target,
    },
    body,
  });
  const res = await fetch(url.toString(), { method: "POST", headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const type = json?.__type || json?.error?.code || json?.error?.__type || "";
    const message = json?.message || json?.Message || json?.error?.message || text.slice(0, 300);
    const err: any = new Error(String(message));
    err.name = String(type).split("#").pop() || "AwsError";
    err.statusCode = res.status;
    throw err;
  }
  return json;
}

export async function awsQueryRequest(params: {
  service: string;
  region?: string;
  action: string;
  version: string;
  queryParams?: Record<string, string>;
  profile?: string;
  endpoint?: string;
  credentials?: AwsCredentials;
}): Promise<any> {
  const profile = params.profile || process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || "default";
  const region = resolveRegion(params.region, profile);
  const credentials = await resolveCredentialsOrDummyForCustomEndpoint({ ...params, region, profile });
  const endpointBase = params.endpoint || process.env.AWS_ENDPOINT_URL || `https://${params.service}.${region}.amazonaws.com/`;
  const url = new URL(endpointBase);
  const form = new URLSearchParams({
    Action: params.action,
    Version: params.version,
    ...(params.queryParams || {}),
  });
  const body = form.toString();
  const headers = signRequest({
    method: "POST",
    url,
    region,
    service: params.service,
    credentials,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body,
  });
  const res = await fetch(url.toString(), { method: "POST", headers, body });
  const text = await res.text();
  const doc = parseXml(text);
  if (!res.ok) {
    const errNode = findPath(doc, "ErrorResponse", "Error");
    const code = childText(errNode, "Code");
    const message = childText(errNode, "Message");
    const err: any = new Error(message || text.slice(0, 300));
    err.name = code || "AwsError";
    err.statusCode = res.status;
    throw err;
  }
  return doc;
}
