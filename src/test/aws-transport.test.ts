import test from "node:test";
import assert from "node:assert";
import { signRequest } from "../utils/aws.js";
import { registerOIDCClient, startSSODeviceAuth, pollSSOToken } from "../auth/sso-flow.js";
import { listSSOAccounts, listSSORoles, getSSORoleCredentials } from "../aws/sso.js";
import { assumeRoleWithSAML, assumeChainedRole } from "../aws/sts.js";

test("signRequest matches the AWS SigV4 documented example", () => {
  const headers = signRequest({
    method: "GET",
    url: new URL("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08"),
    region: "us-east-1",
    service: "iam",
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: "",
    now: new Date("2015-08-30T12:36:00Z"),
    includeContentSha256: false,
  });
  assert.ok(headers.authorization.endsWith("Signature=33f5dad2191de0cb4b7ab912f876876c2c4f72e2991a458f9499233c7b992438"), headers.authorization);
});

test("OIDC, SSO portal, and STS transports work against stubbed fetch", async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; auth: string; body: string }> = [];
  let accountsCall = 0;
  let tokenCalls = 0;

  const jsonRes = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const xmlRes = (xml: string) => new Response(xml, { status: 200, headers: { "content-type": "text/xml" } });

  (globalThis as any).fetch = async (url: any, init: any = {}) => {
    const u = String(url);
    const body = init?.body ? String(init.body) : "";
    seen.push({ url: u, auth: String(init?.headers?.authorization || init?.headers?.Authorization || ""), body });

    if (u.startsWith("https://oidc.")) {
      const payload = JSON.parse(body || "{}");
      if (payload.clientName) return jsonRes({ clientId: "cid", clientSecret: "csecret", clientIdIssuedAt: 1000, clientSecretExpiresAt: 2000 });
      if (payload.startUrl) return jsonRes({ deviceCode: "dc1", userCode: "ABCD-EFGH", verificationUri: "https://example.awsapps.com/start", verificationUriComplete: "https://example.awsapps.com/start?code=ABCD", expiresIn: 600, interval: 5 });
      if (payload.deviceCode) {
        tokenCalls++;
        if (tokenCalls === 1) return jsonRes({ error: "authorization_pending", error_description: "not yet" }, 400);
        return jsonRes({ accessToken: "token-123", expiresIn: 3600 });
      }
    }
    if (u.includes("portal.sso.") && u.includes("/federation/accounts?") || u.includes("portal.sso.") && u.includes("/federation/accounts")) {
      if (u.includes("/roles")) return jsonRes({ roleList: [{ roleName: "Admin" }] });
      accountsCall++;
      if (accountsCall === 1) return jsonRes({ accountList: [{ accountId: "111111111111", accountName: "Main", emailAddress: "a@example.com" }], nextToken: "n1" });
      return jsonRes({ accountList: [{ accountId: "222222222222", accountName: "Second" }] });
    }
    if (u.includes("/federation/credentials")) {
      return jsonRes({ roleCredentials: { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "secret", sessionToken: "sess", expiration: 1893456000000 } });
    }
    if (u.startsWith("https://sts.")) {
      const form = new URLSearchParams(body);
      const action = form.get("Action");
      if (action === "AssumeRoleWithSAML") {
        assert.strictEqual(seen[seen.length - 1].auth, "", "SAML request must be unsigned");
        return xmlRes(`<?xml version="1.0"?><AssumeRoleWithSAMLResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithSAMLResult><Credentials><AccessKeyId>ASIASSAML</AccessKeyId><SecretAccessKey>samlsecret</SecretAccessKey><SessionToken>samltoken</SessionToken><Expiration>2027-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithSAMLResult></AssumeRoleWithSAMLResponse>`);
      }
      if (action === "AssumeRole") {
        assert.ok(seen[seen.length - 1].auth.startsWith("AWS4-HMAC-SHA256 Credential=BASEKEY/"), "AssumeRole must be SigV4 signed");
        return xmlRes(`<?xml version="1.0"?><AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIACHAIN</AccessKeyId><SecretAccessKey>chainsecret</SecretAccessKey><SessionToken>chaintoken</SessionToken><Expiration>2027-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`);
      }
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  try {
    const reg = await registerOIDCClient("us-east-1");
    assert.strictEqual(reg.clientId, "cid");

    const dev = await startSSODeviceAuth("us-east-1", "https://example.awsapps.com/start", reg.clientId, reg.clientSecret);
    assert.strictEqual(dev.userCode, "ABCD-EFGH");

    // First poll returns authorization_pending (mapped name), second succeeds.
    const cache = await pollSSOToken("us-east-1", "https://example.awsapps.com/start", reg.clientId, reg.clientSecret, dev.deviceCode, 0, 60);
    assert.strictEqual(cache.accessToken, "token-123");
    assert.strictEqual(tokenCalls, 2);

    const accounts = await listSSOAccounts("us-east-1", "token-123");
    assert.strictEqual(accounts.length, 2);
    assert.strictEqual(accounts[1].accountId, "222222222222");

    const roles = await listSSORoles("us-east-1", "token-123", "111111111111");
    assert.strictEqual(roles[0].roleName, "Admin");

    const creds = await getSSORoleCredentials({ ssoRegion: "us-east-1", accessToken: "token-123", accountId: "111111111111", roleName: "Admin" });
    assert.strictEqual(creds.accessKeyId, "ASIAEXAMPLE");
    assert.ok(creds.roleArn.includes("111111111111"));

    const samlCreds = await assumeRoleWithSAML({
      samlAssertionBase64: "kGVzdA==",
      roleArn: "arn:aws:iam::111111111111:role/SSO",
      principalArn: "arn:aws:iam::111111111111:saml-provider/Entra",
      region: "us-east-1",
    });
    assert.strictEqual(samlCreds.accessKeyId, "ASIASSAML");
    assert.strictEqual(samlCreds.accountId, "111111111111");

    const chained = await assumeChainedRole({
      baseCredentials: { accessKeyId: "BASEKEY", secretAccessKey: "basesecret", sessionToken: "basetoken", expiration: new Date(), roleArn: "arn:aws:iam::111111111111:role/Base", accountId: "111111111111" },
      targetRoleArn: "arn:aws:iam::222222222222:role/Target",
      region: "us-east-1",
    });
    assert.strictEqual(chained.accessKeyId, "ASIACHAIN");
    assert.strictEqual(chained.accountId, "222222222222");
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
});
