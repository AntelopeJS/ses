import { execFileSync } from "node:child_process";

/** A new self-signed certificate and its private key, in one PEM text. */
export function createCertificate(): string {
  return execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey rsa:2048 -nodes -days 1".split(" "),
      ..."-subj /CN=localhost -keyout - -out -".split(" "),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
}
