import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as auth0 from "@pulumi/auth0";

interface Args {
    enabled: boolean;
    packheavyFqdn: string;
    electricbrainFqdn: string;
    // Comma-separated allowlist of email addresses permitted to log in.
    // Whitespace around each entry is trimmed; case is ignored at match
    // time. Applies tenant-wide — both clients share the allowlist.
    allowedEmails?: pulumi.Output<string>;
    googleClientId?: pulumi.Output<string>;
    googleClientSecret?: pulumi.Output<string>;
    auth0Domain?: pulumi.Output<string>;
    auth0MgmtClientId?: pulumi.Output<string>;
    auth0MgmtClientSecret?: pulumi.Output<string>;
}

export interface IdentityAppResult {
    clientId: pulumi.Output<string | undefined>;
    clientSecretArn: pulumi.Output<string | undefined>;
}

export interface IdentityResult {
    packheavy: IdentityAppResult;
    electricbrain: IdentityAppResult;
    // Shared tenant — same domain/issuer for both apps. googleRedirectUri
    // is also shared (single Google connection in the tenant).
    domain: pulumi.Output<string | undefined>;
    issuer: pulumi.Output<string | undefined>;
    googleRedirectUri: pulumi.Output<string | undefined>;
}

const undef = pulumi.output<string | undefined>(undefined);
const disabledApp: IdentityAppResult = { clientId: undef, clientSecretArn: undef };

const disabled: IdentityResult = {
    packheavy: disabledApp,
    electricbrain: disabledApp,
    domain: undef,
    issuer: undef,
    googleRedirectUri: undef,
};

// Auth0 tenant configured for Universal Login with Google as the only
// connection. Two regular-web-app clients live in the tenant — one per
// poncho app — so credential rotation on one doesn't disrupt the other.
// They share the Google connection and the post-login allowlist Action,
// which is tenant-wide.
//
// You provision the tenant + a Management API M2M client manually
// (Auth0 doesn't expose tenant creation via API). Required scopes on
// the M2M client: read/create/update/delete on clients, connections,
// actions, and triggers.
export function buildIdentity(args: Args): IdentityResult {
    if (!args.enabled) {
        return disabled;
    }

    if (
        !args.allowedEmails ||
        !args.googleClientId ||
        !args.googleClientSecret ||
        !args.auth0Domain ||
        !args.auth0MgmtClientId ||
        !args.auth0MgmtClientSecret
    ) {
        throw new Error(
            "identity.ts: enableAuth0=true requires packheavy:allowedEmails, " +
            "packheavy:googleClientId, packheavy:googleClientSecret, " +
            "packheavy:auth0Domain, packheavy:auth0MgmtClientId, " +
            "packheavy:auth0MgmtClientSecret.",
        );
    }

    const tenant = new auth0.Provider("auth0-tenant", {
        domain: args.auth0Domain,
        clientId: args.auth0MgmtClientId,
        clientSecret: args.auth0MgmtClientSecret,
    });

    const tenantOpts = { provider: tenant } as const;

    // ===== Packheavy app — existing resources, do not rename =====
    // Renaming any of these Pulumi resource IDs forces a replace which
    // rotates the Auth0 client_id/secret (breaking active sessions) and
    // the SecretsManager ARN (breaking the host's secret fetch in
    // run.sh until the next deploy).

    const packheavyApp = new auth0.Client(
        "packheavy",
        {
            name: "packheavy",
            appType: "regular_web",
            oidcConformant: true,
            grantTypes: ["authorization_code", "refresh_token"],
            callbacks: [`https://${args.packheavyFqdn}/auth/user/auth0/callback`],
            allowedLogoutUrls: [`https://${args.packheavyFqdn}/`],
        },
        tenantOpts,
    );

    const packheavyAppCreds = new auth0.ClientCredentials(
        "packheavy-credentials",
        {
            clientId: packheavyApp.clientId,
            authenticationMethod: "client_secret_post",
        },
        tenantOpts,
    );

    const packheavyClientSecretSecret = new aws.secretsmanager.Secret("auth0-client-secret", {
        name: "packheavy/auth0-client-secret",
        description: "Auth0 application client secret (packheavy)",
        recoveryWindowInDays: 0,
    });

    new aws.secretsmanager.SecretVersion("auth0-client-secret-v", {
        secretId: packheavyClientSecretSecret.id,
        secretString: packheavyAppCreds.clientSecret,
    });

    // ===== Electricbrain app — new =====

    const electricbrainApp = new auth0.Client(
        "electricbrain",
        {
            name: "electricbrain",
            appType: "regular_web",
            oidcConformant: true,
            grantTypes: ["authorization_code", "refresh_token"],
            callbacks: [`https://${args.electricbrainFqdn}/auth/user/auth0/callback`],
            allowedLogoutUrls: [`https://${args.electricbrainFqdn}/`],
        },
        tenantOpts,
    );

    const electricbrainAppCreds = new auth0.ClientCredentials(
        "electricbrain-credentials",
        {
            clientId: electricbrainApp.clientId,
            authenticationMethod: "client_secret_post",
        },
        tenantOpts,
    );

    const electricbrainClientSecretSecret = new aws.secretsmanager.Secret(
        "electricbrain-auth0-client-secret",
        {
            name: "electricbrain/auth0-client-secret",
            description: "Auth0 application client secret (electricbrain)",
            recoveryWindowInDays: 0,
        },
    );

    new aws.secretsmanager.SecretVersion("electricbrain-auth0-client-secret-v", {
        secretId: electricbrainClientSecretSecret.id,
        secretString: electricbrainAppCreds.clientSecret,
    });

    // ===== Google connection — shared, both clients enabled =====

    const googleConn = new auth0.Connection(
        "google",
        {
            name: "google-oauth2",
            strategy: "google-oauth2",
            options: {
                clientId: args.googleClientId,
                clientSecret: args.googleClientSecret,
                scopes: ["email", "profile"],
            },
        },
        tenantOpts,
    );

    new auth0.ConnectionClients(
        "google-clients",
        {
            connectionId: googleConn.id,
            enabledClients: [packheavyApp.clientId, electricbrainApp.clientId],
        },
        tenantOpts,
    );

    // ===== Post-login allowlist Action — tenant-wide =====

    const allowlistCode = args.allowedEmails.apply((csv) => {
        const list = csv
            .split(",")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => e.length > 0);
        return `exports.onExecutePostLogin = async (event, api) => {
  const allow = ${JSON.stringify(list)};
  const userEmail = (event.user && event.user.email || "").toLowerCase();
  if (!allow.includes(userEmail)) {
    api.access.deny("Email not on allowlist: " + userEmail);
  }
};
`;
    });

    const allowlistAction = new auth0.Action(
        "email-allowlist",
        {
            name: "packheavy-email-allowlist",
            code: allowlistCode,
            deploy: true,
            supportedTriggers: { id: "post-login", version: "v3" },
        },
        tenantOpts,
    );

    new auth0.TriggerActions(
        "post-login-actions",
        {
            trigger: "post-login",
            actions: [{ id: allowlistAction.id, displayName: allowlistAction.name }],
        },
        { ...tenantOpts, dependsOn: [allowlistAction] },
    );

    const issuer = pulumi.interpolate`https://${args.auth0Domain}/`;
    const domainUrl = pulumi.interpolate`https://${args.auth0Domain}`;
    // Paste this URL into your Google OAuth client's "Authorised redirect
    // URIs" so Auth0 can finish the OIDC handshake with Google.
    const googleRedirect = pulumi.interpolate`https://${args.auth0Domain}/login/callback`;

    return {
        packheavy: {
            clientId: packheavyApp.clientId.apply((v): string | undefined => v),
            clientSecretArn: packheavyClientSecretSecret.arn.apply((v): string | undefined => v),
        },
        electricbrain: {
            clientId: electricbrainApp.clientId.apply((v): string | undefined => v),
            clientSecretArn: electricbrainClientSecretSecret.arn.apply(
                (v): string | undefined => v,
            ),
        },
        domain: domainUrl.apply((v): string | undefined => v),
        issuer: issuer.apply((v): string | undefined => v),
        googleRedirectUri: googleRedirect.apply((v): string | undefined => v),
    };
}
