import https from "node:https";
import { execFile } from "node:child_process";
import type { AWSCredentials } from "../types.js";

export interface ConsoleUrlOptions {
  destination?: string;
  region?: string;
  durationSeconds?: number;
}

/**
 * Retrieves an AWS Management Console federation sign-in URL using STS session credentials.
 */
export async function getConsoleLoginUrl(
  creds: AWSCredentials,
  options: ConsoleUrlOptions = {}
): Promise<string> {
  const {
    destination = "https://console.aws.amazon.com/",
    region,
  } = options;

  const sessionData = JSON.stringify({
    sessionId: creds.accessKeyId,
    sessionKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
  });

  const getSigninTokenUrl = `https://signin.aws.amazon.com/federation?Action=getSigninToken&SessionType=json&Session=${encodeURIComponent(
    sessionData
  )}`;

  const signinToken = await new Promise<string>((resolve, reject) => {
    https
      .get(getSigninTokenUrl, (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) {
              return reject(
                new Error(
                  `AWS Federation service returned HTTP ${res.statusCode}: ${data}`
                )
              );
            }
            const parsed = JSON.parse(data);
            if (parsed.SigninToken) {
              resolve(parsed.SigninToken);
            } else {
              reject(new Error("No SigninToken found in AWS Federation response."));
            }
          } catch (err) {
            reject(err);
          }
        });
      })
      .on("error", (err) => reject(err));
  });

  const targetDestination = region
    ? `https://${region}.console.aws.amazon.com/console/home?region=${region}`
    : destination;

  const loginUrl = `https://signin.aws.amazon.com/federation?Action=login&Issuer=aws-entra-login&Destination=${encodeURIComponent(
    targetDestination
  )}&SigninToken=${encodeURIComponent(signinToken)}`;

  return loginUrl;
}

/**
 * Opens a URL in the user's default browser cross-platform.
 */
export function openBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const platform = process.platform;
    const attempts: Array<[string, string[]]> =
      platform === "darwin"
        ? [["open", [url]]]
        : platform === "win32"
          ? [["rundll32", ["url.dll,FileProtocolHandler", url]]]
          : [["xdg-open", [url]], ["sensible-browser", [url]], ["x-www-browser", [url]]];
    const tryNext = (i: number): void => {
      if (i >= attempts.length) return resolve(false);
      const [cmd, args] = attempts[i];
      execFile(cmd, args, { stdio: "ignore" }, (err) => {
        if (!err) resolve(true);
        else tryNext(i + 1);
      });
    };
    tryNext(0);
  });
}
