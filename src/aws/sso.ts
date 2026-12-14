import { SSOAccount, SSORole, AWSCredentials } from "../types.js";

/**
 * AWS SSO portal API (ListAccounts / ListAccountRoles / GetRoleCredentials).
 * Authenticated with the SSO access token as a query parameter — no SigV4
 * signing required, so plain fetch replaces the SDK client.
 */
async function portalGet(ssoRegion: string, path: string, params: Record<string, string>): Promise<any> {
  const url = new URL(`https://portal.sso.${ssoRegion}.amazonaws.com/federation/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString());
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const message = json?.error?.message || json?.message || json?.error || text.slice(0, 300);
    const err: any = new Error(String(message));
    err.name = json?.error?.code || "AwsError";
    err.statusCode = res.status;
    throw err;
  }
  return json;
}

/**
 * Lists all AWS accounts accessible to the authenticated SSO user.
 */
export async function listSSOAccounts(
  ssoRegion: string,
  accessToken: string
): Promise<SSOAccount[]> {
  const accounts: SSOAccount[] = [];
  let nextToken: string | undefined;

  do {
    const res = await portalGet(ssoRegion, "accounts", {
      access_token: accessToken,
      ...(nextToken ? { nextToken } : {}),
    });

    if (res.accountList) {
      for (const acc of res.accountList) {
        if (acc.accountId) {
          accounts.push({
            accountId: acc.accountId,
            accountName: acc.accountName || acc.accountId,
            emailAddress: acc.emailAddress,
          });
        }
      }
    }

    nextToken = res.nextToken;
  } while (nextToken);

  return accounts;
}

/**
 * Lists all SSO roles assigned to the user in a given AWS account.
 */
export async function listSSORoles(
  ssoRegion: string,
  accessToken: string,
  accountId: string
): Promise<SSORole[]> {
  const roles: SSORole[] = [];
  let nextToken: string | undefined;

  do {
    const res = await portalGet(ssoRegion, `accounts/${encodeURIComponent(accountId)}/roles`, {
      access_token: accessToken,
      ...(nextToken ? { nextToken } : {}),
    });

    if (res.roleList) {
      for (const role of res.roleList) {
        if (role.roleName) {
          roles.push({
            roleName: role.roleName,
            accountId,
          });
        }
      }
    }

    nextToken = res.nextToken;
  } while (nextToken);

  return roles;
}

/**
 * Obtains temporary STS credentials for an SSO account and role.
 */
export async function getSSORoleCredentials(params: {
  ssoRegion: string;
  accessToken: string;
  accountId: string;
  roleName: string;
}): Promise<AWSCredentials> {
  const res = await portalGet(params.ssoRegion, "credentials", {
    access_token: params.accessToken,
    account_id: params.accountId,
    role_name: params.roleName,
  });

  if (
    !res.roleCredentials?.accessKeyId ||
    !res.roleCredentials?.secretAccessKey ||
    !res.roleCredentials?.sessionToken
  ) {
    throw new Error(
      `Failed to retrieve AWS SSO credentials for role '${params.roleName}' in account '${params.accountId}'.`
    );
  }

  const expiration = res.roleCredentials.expiration
    ? new Date(res.roleCredentials.expiration)
    : new Date(Date.now() + 3600 * 1000);

  return {
    accessKeyId: res.roleCredentials.accessKeyId,
    secretAccessKey: res.roleCredentials.secretAccessKey,
    sessionToken: res.roleCredentials.sessionToken,
    expiration,
    roleArn: `arn:aws:iam::${params.accountId}:role/aws-reserved/sso.amazonaws.com/${params.roleName}`,
    accountId: params.accountId,
  };
}
